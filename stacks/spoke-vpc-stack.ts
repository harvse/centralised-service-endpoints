import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

interface SpokeVpcStackProps extends cdk.StackProps {
    /**
     * The CIDR block to use for the VPC.
     */
    readonly cidrBlock: string;

    /**
     * The transit gateway to attach the VPC to.
     */
    readonly transitGateway: cdk.aws_ec2.CfnTransitGateway;

    /**
     * The private hosted zones providing DNS for interface endpoints.
     */
    readonly hostedZones: cdk.aws_route53.HostedZone[];

    /**
     * The role to assume when associating the VPC to private hosted zones.
     */
    readonly assocRole: cdk.aws_iam.Role;
}

export class SpokeVpcStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: SpokeVpcStackProps) {
        super(scope, id, props);

        // Create a VPC without any gateways to avoid CDK default routing, and subnets for each purpose in each AZ
        const vpc = new cdk.aws_ec2.Vpc(this, 'Vpc', {
            createInternetGateway: false,
            ipAddresses: cdk.aws_ec2.IpAddresses.cidr(props.cidrBlock),
            natGateways: 0,
            subnetConfiguration: [
                { cidrMask: 28, name: 'instance', subnetType: cdk.aws_ec2.SubnetType.PRIVATE_ISOLATED },
                { name: 'transit', subnetType: cdk.aws_ec2.SubnetType.PRIVATE_ISOLATED },
            ],
        });

        // Create a shared log group for the custom resources
        const attachVpcToHostedZonesLogGroup = new cdk.aws_logs.LogGroup(this, 'AttachVpcToHostedZonesLogGroup', {
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // Attach each hosted zone to the VPC
        props.hostedZones.forEach((hostedZone) => {
            // Define parameters common among the custom resources
            const common: Omit<cdk.custom_resources.AwsSdkCall, 'action'> = {
                parameters: {
                    HostedZoneId: hostedZone.hostedZoneId,
                    VPC: { VPCId: vpc.vpcId, VPCRegion: vpc.env.region },
                },
                service: 'route-53',
            };
            const authCommon = {
                ...common,
                assumedRoleArn: props.assocRole.roleArn,
                physicalResourceId: cdk.custom_resources.PhysicalResourceId.of('AuthoriseVpc'),
            };
            const assocCommon = {
                ...common,
                physicalResourceId: cdk.custom_resources.PhysicalResourceId.of('AssociateVpc'),
            };

            // Define custom resources to authorise and associate the VPC
            const auth = new cdk.custom_resources.AwsCustomResource(
                this,
                `${cdk.Names.nodeUniqueId(hostedZone.node)}Authorisation`,
                {
                    installLatestAwsSdk: false,
                    logGroup: attachVpcToHostedZonesLogGroup,
                    onUpdate: { ...authCommon, action: 'CreateVPCAssociationAuthorization' },
                    onDelete: { ...authCommon, action: 'DeleteVPCAssociationAuthorization' },
                    policy: cdk.custom_resources.AwsCustomResourcePolicy.fromSdkCalls({
                        resources: cdk.custom_resources.AwsCustomResourcePolicy.ANY_RESOURCE,
                    }),
                },
            );
            const assoc = new cdk.custom_resources.AwsCustomResource(
                this,
                `${cdk.Names.nodeUniqueId(hostedZone.node)}Association`,
                {
                    installLatestAwsSdk: false,
                    logGroup: attachVpcToHostedZonesLogGroup,
                    onUpdate: { ...assocCommon, action: 'AssociateVPCWithHostedZone' },
                    onDelete: { ...assocCommon, action: 'DisassociateVPCFromHostedZone' },
                    policy: cdk.custom_resources.AwsCustomResourcePolicy.fromStatements([
                        new cdk.aws_iam.PolicyStatement({
                            actions: [
                                'ec2:DescribeVpcs',
                                'route53:AssociateVPCWithHostedZone',
                                'route53:DisassociateVPCFromHostedZone',
                            ],
                            resources: ['*'],
                        }),
                    ]),
                },
            );

            // Add dependency from the association to the authorisation so they happen in order
            assoc.node.addDependency(auth);
        });

        // Attach the VPC to the transit gateway
        const attachment = new cdk.aws_ec2.CfnTransitGatewayAttachment(this, 'TransitGatewayAttachment', {
            subnetIds: vpc.selectSubnets({ subnetGroupName: 'transit' }).subnetIds,
            transitGatewayId: props.transitGateway.attrId,
            vpcId: vpc.vpcId,
        });

        // Setup routing from the instance subnets to the transit gateway - depend on the attachment
        vpc.selectSubnets({ subnetGroupName: 'instance' }).subnets.forEach(({ routeTable }, i) =>
            new cdk.aws_ec2.CfnRoute(this, `IsolatedToGateway_${i + 1}`, {
                routeTableId: routeTable.routeTableId,
                destinationCidrBlock: '0.0.0.0/0',
                transitGatewayId: attachment.transitGatewayId,
            }).node.addDependency(attachment),
        );

        // Create an instance with SSM permissions in an instance subnet
        new cdk.aws_ec2.Instance(this, 'Instance', {
            instanceType: cdk.aws_ec2.InstanceType.of(cdk.aws_ec2.InstanceClass.T3, cdk.aws_ec2.InstanceSize.MICRO),
            machineImage: cdk.aws_ec2.MachineImage.latestAmazonLinux2023(),
            ssmSessionPermissions: true,
            vpc,
            vpcSubnets: { subnetGroupName: 'instance' },
        });
    }
}
