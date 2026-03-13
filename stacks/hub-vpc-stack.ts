import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';

interface HubVpcStackProps extends cdk.StackProps {
    /**
     * The AWS services to create interface VPC endpoints for.
     */
    readonly interfaceServices: cdk.aws_ec2.InterfaceVpcEndpointAwsService[];
}

export class HubVpcStack extends cdk.Stack {
    private _transitGateway: cdk.aws_ec2.CfnTransitGateway;
    private _hostedZones: cdk.aws_route53.HostedZone[] = [];
    private _assocRole: cdk.aws_iam.Role;

    constructor(scope: Construct, id: string, props: HubVpcStackProps) {
        super(scope, id, props);

        // Create a VPC without any gateways to avoid CDK default routing, and subnets for each purpose in each AZ
        const vpc = new cdk.aws_ec2.Vpc(this, 'NetworkVpc', {
            createInternetGateway: false,
            enableDnsHostnames: true,
            enableDnsSupport: true,
            natGateways: 0,
            subnetConfiguration: [
                { name: 'endpoints', subnetType: cdk.aws_ec2.SubnetType.PRIVATE_ISOLATED },
                { cidrMask: 28, name: 'transit', subnetType: cdk.aws_ec2.SubnetType.PRIVATE_ISOLATED },
            ],
        });

        // Create a transit gateway
        this._transitGateway = new cdk.aws_ec2.CfnTransitGateway(this, 'TransitGateway');

        // Attach the VPC to the transit gateway. Enable appliance mode to avoid cross AZ return traffic
        const attachment = new cdk.aws_ec2.CfnTransitGatewayAttachment(this, 'TransitGatewayAttachment', {
            options: { ApplianceModeSupport: 'enable' },
            subnetIds: vpc.selectSubnets({ subnetGroupName: 'transit' }).subnetIds,
            transitGatewayId: this._transitGateway.attrId,
            vpcId: vpc.vpcId,
        });

        // Create a security group that allows ingress traffic
        // TODO: Trim this down by CIDR
        const securityGroup = new cdk.aws_ec2.SecurityGroup(this, 'IngressSecurityGroup', {
            vpc,
            allowAllOutbound: false,
        });
        securityGroup.addIngressRule(cdk.aws_ec2.Peer.anyIpv4(), cdk.aws_ec2.Port.tcp(443));

        props.interfaceServices.forEach((service) => {
            // Create service endpoints
            const endpoint = new cdk.aws_ec2.InterfaceVpcEndpoint(this, `${service.shortName}Endpoint`, {
                privateDnsEnabled: false,
                service: service,
                subnets: { subnetGroupName: 'endpoints' },
                vpc,
                open: false,
                securityGroups: [securityGroup],
            });

            // Create private hosted zones
            const hostedZone = new cdk.aws_route53.PrivateHostedZone(this, `${service.shortName}HostedZone`, {
                addTrailingDot: false,
                vpc,
                zoneName: cdk.Lazy.string({
                    produce: () => (this.resolve(service.name) as string).split('.').reverse().join('.'),
                }),
            });
            this._hostedZones.push(hostedZone);

            // Link hosted zone to endpoint
            new cdk.aws_route53.ARecord(this, `${service.shortName}Alias`, {
                target: cdk.aws_route53.RecordTarget.fromAlias(
                    new cdk.aws_route53_targets.InterfaceVpcEndpointTarget(endpoint),
                ),
                zone: hostedZone,
            });
        });

        // Create a role that can be assumed to assosciate the hosted zones
        this._assocRole = new cdk.aws_iam.Role(this, 'AssocRole', {
            // TODO: Figure out how to trim this down
            assumedBy: new cdk.aws_iam.AnyPrincipal(),
            inlinePolicies: {
                AssociateVpc: new cdk.aws_iam.PolicyDocument({
                    statements: [
                        new cdk.aws_iam.PolicyStatement({
                            actions: [
                                'route53:CreateVPCAssociationAuthorization',
                                'route53:DeleteVPCAssociationAuthorization',
                            ],
                            resources: ['*'],
                        }),
                    ],
                }),
            },
        });

        // Send all traffic from the endpoint subnets back to the transit gateway - depend on the attachment
        vpc.selectSubnets({ subnetGroupName: 'endpoints' }).subnets.forEach(({ routeTable }, i) =>
            new cdk.aws_ec2.CfnRoute(this, `EndpointsToTransit_${i + 1}`, {
                destinationCidrBlock: '0.0.0.0/0',
                routeTableId: routeTable.routeTableId,
                transitGatewayId: this._transitGateway.attrId,
            }).node.addDependency(attachment),
        );
    }

    public get transitGateway() {
        return this._transitGateway;
    }

    public get hostedZones() {
        return this._hostedZones;
    }

    public get assocRole() {
        return this._assocRole;
    }
}
